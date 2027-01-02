"use strict";
// Fast-path KiCad PCB typed-array pool readers and deferred footprint deduplication
// for WaffleKiCadImport (paired with engine/src/kicad_fast.rs and engine/bridge.js).
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");

globalThis.WaffleKiCadPCBFast = (() => {
  const EMPTY_VIA_NODE = Object.freeze(["via"]);
  const HASH_1 = new Int32Array(1), HASH_2 = new Int32Array(2), HASH_4 = new Int32Array(4), HASH_7 = new Int32Array(7);

  const fpShapeStyle = (l, side) => l === (side === "Bottom" ? "Mechanical 14" : "Mechanical 13") ? "package" : l === "Silk" || l === "Bottom silk" ? "silk" : "body";
  const fastRecordAddr = (head, rawUuid, sibIdx) => head + (rawUuid ? " " + rawUuid.slice(0, 72) : "") + " #" + sibIdx;

  // Single owner of KiCad UUID/tstamp validation (1..64 hex+dash chars with at least one non-zero).
  function sourceIdFrom(raw) {
    if (!raw || raw.length > 64) return "";
    let hasNonZero = false, hasUpper = false;
    for (let i = 0; i < raw.length; i++) {
      const c = raw.charCodeAt(i);
      if (c === 48 || c === 45) continue;
      if ((c >= 49 && c <= 57) || (c >= 97 && c <= 102)) { hasNonZero = true; continue; }
      if (c >= 65 && c <= 70) { hasNonZero = true; hasUpper = true; continue; }
      return "";
    }
    return !hasNonZero ? "" : hasUpper ? raw.toLowerCase() : raw;
  }

  function scanFastNets(k, pools, markRoutedPair) {
    const isSeg = k._kRun === "segment", ly = pools.layout, strs = pools.strs, none = ly.none;
    const u = isSeg ? pools.segsU32 : pools.viasU32, stride = isSeg ? ly.segU32 : ly.viaU32;
    const offA = isSeg ? ly.segNetA : ly.viaNetA, offB = isSeg ? ly.segNetB : ly.viaNetB;
    let prevA = none, prevB = none;
    for (let idx = k.start, end = k.start + k.count; idx < end; idx++) {
      const uo = idx * stride, na = u[uo + offA], nb = u[uo + offB];
      if (na === none || (na === prevA && nb === prevB)) continue;
      prevA = na; prevB = nb;
      markRoutedPair(strs[na], nb === none ? null : strs[nb]);
    }
  }

  function addFastWrittenNets(pools, written) {
    const ly = pools.layout, strs = pools.strs, none = ly.none;
    for (const [u, stride, offA, offB] of [
      [pools.segsU32, ly.segU32, ly.segNetA, ly.segNetB],
      [pools.viasU32, ly.viaU32, ly.viaNetA, ly.viaNetB]
    ]) if (u) {
      for (let o = 0; o < u.length; o += stride) {
        const na = u[o + offA], nb = u[o + offB];
        if (na !== none) written.add(strs[nb !== none ? nb : na]);
      }
    }
  }

  function touchFastFpLayers(run, pools, L) {
    const u = pools.fpLinesU32, strs = pools.strs;
    let last = -1, lastValid = false, valid = 0;
    for (let idx = run.start, end = run.start + run.count; idx < end; idx++) {
      const id = u[idx];
      if (id !== last) { last = id; lastValid = !!L.layer(strs[id]); }
      if (lastValid) valid++;
    }
    return valid;
  }

  function materializeFpEntries(entries, pools, side, L, r6) {
    if (!pools) return entries;
    let hasRun = false;
    for (let i = 0; i < entries.length; i++) if (entries[i]._fpRun) { hasRun = true; break; }
    if (!hasRun) return entries;
    const f = pools.fpLinesF64, u = pools.fpLinesU32, strs = pools.strs, stride = pools.layout.fpLineF64;
    const out = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e._fpRun) { out.push(e); continue; }
      const run = e._fpRun;
      for (let idx = run.start, end = run.start + run.count; idx < end; idx++) {
        const l = L.layer(strs[u[idx]]);
        if (!l) continue;
        const style = fpShapeStyle(l, side), o = idx * stride;
        const ps = [[r6(f[o]), r6(f[o + 1])], [r6(f[o + 2]), r6(f[o + 3])]], width = f[o + 4];
        out.push(style === "package"
          ? {kind: "path", points: ps, style, width, closed: false, fill: false}
          : {kind: "path", points: ps, style, width, layer: l, closed: false, fill: false});
      }
    }
    return out;
  }

  function hashFpEntries(entries, shapeTotal, pools, side, L, r6) {
    const fnv = WaffleGeometry.fnv1a, f = pools?.fpLinesF64, u = pools?.fpLinesU32, strs = pools?.strs;
    const stride = pools?.layout.fpLineF64 || 5, h1 = HASH_1, h2 = HASH_2, h4 = HASH_4, b = HASH_7;
    h1[0] = shapeTotal;
    let h = fnv(h1);
    for (let i = 0; i < entries.length; i++) {
      const s = entries[i];
      if (s._fpRun) {
        const run = s._fpRun;
        let lastLid = -1, lastValid = false, lastStyleHash = 0;
        b[0] = 1;
        for (let idx = run.start, end = run.start + run.count; idx < end; idx++) {
          const lid = u[idx];
          if (lid !== lastLid) {
            lastLid = lid;
            const l = L.layer(strs[lid]);
            lastValid = !!l;
            if (lastValid) {
              const style = fpShapeStyle(l, side);
              lastStyleHash = fnv(style === "package" ? "" : l, fnv(style));
            }
          }
          if (!lastValid) continue;
          const o = idx * stride;
          b[1] = lastStyleHash;
          b[2] = f[o + 4] * 1e4 | 0;
          b[3] = r6(f[o]) * 1e4 | 0; b[4] = r6(f[o + 1]) * 1e4 | 0;
          b[5] = r6(f[o + 2]) * 1e4 | 0; b[6] = r6(f[o + 3]) * 1e4 | 0;
          h = fnv(b, h);
        }
        continue;
      }
      const styleHash = fnv(s.layer || "", fnv(s.style || ""));
      if (s.kind === "path" && s.points) {
        const ps = s.points;
        if (ps.length === 2 && !s.closed && !s.fill) {
          b[0] = 1; b[1] = styleHash; b[2] = (s.width || 0) * 1e4 | 0;
          b[3] = ps[0][0] * 1e4 | 0; b[4] = ps[0][1] * 1e4 | 0;
          b[5] = ps[1][0] * 1e4 | 0; b[6] = ps[1][1] * 1e4 | 0;
          h = fnv(b, h);
        } else {
          h4[0] = 1 + (s.closed ? 16 : 0) + (s.fill ? 32 : 0);
          h4[1] = styleHash; h4[2] = (s.width || 0) * 1e4 | 0; h4[3] = ps.length;
          h = fnv(h4, h);
          for (let j = 0; j < ps.length; j++) {
            h2[0] = ps[j][0] * 1e4 | 0; h2[1] = ps[j][1] * 1e4 | 0;
            h = fnv(h2, h);
          }
        }
      } else if (s.kind === "circle") {
        b[0] = 2 + (s.fill ? 32 : 0); b[1] = styleHash; b[2] = (s.width || 0) * 1e4 | 0;
        b[3] = (s.x || 0) * 1e4 | 0; b[4] = (s.y || 0) * 1e4 | 0; b[5] = (s.r || 0) * 1e4 | 0; b[6] = 0;
        h = fnv(b, h);
      } else {
        b[0] = 3; b[1] = styleHash; b[2] = (s.size || 0) * 1e4 | 0;
        b[3] = (s.x || 0) * 1e4 | 0; b[4] = (s.y || 0) * 1e4 | 0; b[5] = (s.angle || 0) * 1e4 | 0;
        b[6] = s.text ? fnv(s.text) : 0;
        h = fnv(b, h);
      }
    }
    return h;
  }

  function sameFpEntries(existing, entries, shapeTotal, pools, side, L, r6) {
    if (existing.length !== shapeTotal) return false;
    const f = pools?.fpLinesF64, u = pools?.fpLinesU32, strs = pools?.strs, stride = pools?.layout.fpLineF64 || 5;
    let si = 0, lastLid = -1, lastValid = false, lastLayer, lastStyle = "", lastKeyCount = 6;
    for (let i = 0; i < entries.length; i++) {
      const y = entries[i];
      if (y._fpRun) {
        const run = y._fpRun;
        for (let idx = run.start, end = run.start + run.count; idx < end; idx++) {
          const lid = u[idx];
          if (lid !== lastLid) {
            lastLid = lid;
            const l = L.layer(strs[lid]);
            lastValid = !!l;
            if (lastValid) {
              lastStyle = fpShapeStyle(l, side);
              lastLayer = lastStyle === "package" ? undefined : l;
              lastKeyCount = lastLayer === undefined ? 6 : 7;
            }
          }
          if (!lastValid) continue;
          const x = existing[si++], o = idx * stride;
          if (!x || Object.keys(x).length !== lastKeyCount || x.kind !== "path" || x.style !== lastStyle ||
              x.layer !== lastLayer || x.width !== f[o + 4] || x.closed !== false || x.fill !== false ||
              !x.points || x.points.length !== 2 ||
              x.points[0][0] !== r6(f[o]) || x.points[0][1] !== r6(f[o + 1]) ||
              x.points[1][0] !== r6(f[o + 2]) || x.points[1][1] !== r6(f[o + 3])) return false;
        }
        continue;
      }
      const x = existing[si++];
      if (x === y) continue;
      if (!x || x.kind !== y.kind || x.style !== y.style || x.layer !== y.layer || x.width !== y.width ||
          x.closed !== y.closed || x.fill !== y.fill) return false;
      const expectedKeys = 6 + (x.layer !== undefined ? 1 : 0) + (x.maskExpansion !== undefined ? 1 : 0);
      if (x.kind === "path" && x.maskExpansion === y.maskExpansion &&
          Object.keys(x).length === expectedKeys && Object.keys(y).length === expectedKeys) {
        const px = x.points, py = y.points;
        if (!px || !py || px.length !== py.length) return false;
        for (let j = 0; j < px.length; j++) if (px[j][0] !== py[j][0] || px[j][1] !== py[j][1]) return false;
      } else if (JSON.stringify(x) !== JSON.stringify(y)) return false;
    }
    return si === existing.length;
  }

  function footprintDefinitions(r6) {
    const byBucket = new Map(), list = [];
    return {
      list,
      add(def, idKey, about, footprint, shapeEntries, shapeTotal, pools, side, L) {
        const {shapes, ...meta} = footprint;
        const entries = shapeEntries ?? shapes, total = shapeEntries ? shapeTotal : shapes.length;
        const bucketKey = JSON.stringify([idKey, about, meta]) + "\0" + total + "\0" + hashFpEntries(entries, total, pools, side, L, r6);
        let bucket = byBucket.get(bucketKey);
        if (bucket) {
          for (let i = 0; i < bucket.length; i++) if (sameFpEntries(bucket[i].footprint.shapes, entries, total, pools, side, L, r6)) return bucket[i];
          if (shapeEntries) footprint.shapes = materializeFpEntries(shapeEntries, pools, side, L, r6);
          bucket.push(def);
        } else {
          if (shapeEntries) footprint.shapes = materializeFpEntries(shapeEntries, pools, side, L, r6);
          byBucket.set(bucketKey, [def]);
        }
        list.push(def);
        return def;
      }
    };
  }

  function prepareViaProtection(viaDefaults, applyViaProtection) {
    /** @type {Record<string, any>} */
    const proto = {};
    const loss = applyViaProtection(proto, EMPTY_VIA_NODE, viaDefaults);
    return {tent: proto.tent, ipc4761: proto.ipc4761, ipcSides: proto.ipcSides, loss};
  }

  function readFastSegments(run, pools, L, netOf, doc, audit, nextId) {
    const f = pools.segsF64, u = pools.segsU32, strs = pools.strs, ly = pools.layout, items = doc.items;
    const fStride = ly.segF64, uStride = ly.segU32, none = ly.none, fLock = ly.locked;
    const oSib = ly.segSib, oLayer = ly.segLayer, oNetA = ly.segNetA, oNetB = ly.segNetB, oUuid = ly.segUuid, oFlags = ly.segFlags;
    let lastLid = none, lastLayer = null, lastNa = none, lastNb = none, lastNet = "";
    for (let idx = run.start, end = run.start + run.count; idx < end; idx++) {
      const fo = idx * fStride, uo = idx * uStride;
      const lid = u[uo + oLayer], na = u[uo + oNetA], nb = u[uo + oNetB], uid = u[uo + oUuid], fl = u[uo + oFlags];
      if (lid !== lastLid) { lastLid = lid; lastLayer = L.layer(strs[lid]); }
      if (na !== lastNa || nb !== lastNb) { lastNa = na; lastNb = nb; lastNet = na === none ? "" : netOf.pair(strs[na], nb === none ? null : strs[nb]); }
      const rawUuid = uid === none ? "" : strs[uid], srcId = sourceIdFrom(rawUuid);
      /** @type {Record<string, any>} */
      const item = {id: nextId()};
      if (srcId) item.kicadSourceId = srcId;
      item.kind = "track";
      item.points = [[f[fo], f[fo + 1]], [f[fo + 2], f[fo + 3]]];
      item.layer = lastLayer;
      item.width = f[fo + 4];
      item.net = lastNet;
      if (fl & fLock) item.locked = true;
      const first = items.length;
      items.push(item);
      if (audit) {
        const addr = fastRecordAddr("segment", rawUuid, u[uo + oSib]);
        audit.record("track", "kept", addr, item);
        audit.produced("pcb", addr, items, first);
      }
    }
  }

  function readFastVias(run, pools, L, netOf, viaProto, doc, audit, helpers) {
    const {nextId, isCopper, outcome} = helpers;
    const f = pools.viasF64, u = pools.viasU32, strs = pools.strs, ly = pools.layout, items = doc.items;
    const fStride = ly.viaF64, uStride = ly.viaU32, none = ly.none, fLock = ly.locked, fMicro = ly.micro;
    const oSib = ly.viaSib, oLa = ly.viaLayerA, oLb = ly.viaLayerB, oNetA = ly.viaNetA, oNetB = ly.viaNetB, oUuid = ly.viaUuid, oFlags = ly.viaFlags;
    const {tent, ipc4761, ipcSides, loss} = viaProto;
    let lastLa = -1, lastLb = -1, lastFrom = null, lastTo = null, lastNa = none, lastNb = none, lastNet = "";
    for (let idx = run.start, end = run.start + run.count; idx < end; idx++) {
      const fo = idx * fStride, uo = idx * uStride;
      const laId = u[uo + oLa], lbId = u[uo + oLb], na = u[uo + oNetA], nb = u[uo + oNetB], uid = u[uo + oUuid], fl = u[uo + oFlags];
      if (na !== lastNa || nb !== lastNb) { lastNa = na; lastNb = nb; lastNet = na === none ? "" : netOf.pair(strs[na], nb === none ? null : strs[nb]); }
      if (laId !== lastLa || lbId !== lastLb) {
        lastLa = laId; lastLb = lbId;
        const a = laId === none ? null : L.layer(strs[laId]), b = lbId === none ? null : L.layer(strs[lbId]);
        const through = (a === "Top" || b === "Top") && (a === "Bottom" || b === "Bottom");
        if (isCopper(a) && isCopper(b) && !through) { lastFrom = a; lastTo = b; }
        else { lastFrom = null; lastTo = null; }
      }
      const rawUuid = uid === none ? "" : strs[uid], srcId = sourceIdFrom(rawUuid);
      /** @type {Record<string, any>} */
      const v = {id: nextId(), kind: "via", x: f[fo], y: f[fo + 1], diameter: f[fo + 2], drill: f[fo + 3], layer: "Multi", net: lastNet};
      if (fl & fLock) v.locked = true;
      if (srcId) v.kicadSourceId = srcId;
      if (lastFrom) { v.fromLayer = lastFrom; v.toLayer = lastTo; }
      if (fl & fMicro) v.microvia = true;
      if (tent) v.tent = {...tent};
      if (ipc4761) { v.ipc4761 = ipc4761; if (ipcSides) v.ipcSides = ipcSides; }
      const first = items.length;
      items.push(v);
      if (audit) {
        const addr = fastRecordAddr("via", rawUuid, u[uo + oSib]);
        outcome(audit, "via", addr, v, loss);
        audit.produced("pcb", addr, items, first);
      }
    }
  }

  return Object.freeze({
    fpShapeStyle, sourceIdFrom, scanFastNets, addFastWrittenNets,
    touchFastFpLayers, materializeFpEntries, footprintDefinitions,
    prepareViaProtection, readFastSegments, readFastVias
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleKiCadPCBFast;
