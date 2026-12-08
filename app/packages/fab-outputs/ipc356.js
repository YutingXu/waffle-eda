"use strict";

// IPC-D-356 / IPC-D-356A bare-board electrical test netlist export.
//
// Emits standard fixed-column 80-character IPC-D-356A test records from the
// shared WaffleFabOutputs fabrication model so every test point agrees with
// the Gerber, Excellon, IPC-2581 and ODB++ outputs feature for feature:
//   - C  ...                Header comments (<= 80 columns)
//   - P  JOB / CODE 00 / UNITS CUST 0|1 / DIM N / VER IPC-D-356A / IMAGE PRIMARY
//   - P  NNAME<nnnn> <net>  IPC-D-356A aliases for net names > 14 characters (<= 80 columns)
//   - 317                   Plated through-hole component pads and through vias
//   - 327                   Surface-mount pads and outer-layer copper lands (top A01, bottom A02)
//   - 307                   Blind and buried vias (A01, A02, or internal A03+)
//   - 367                   Unplated mechanical / mounting holes (NPTH, N/C)
//   - 999                   End-of-file record
//
// Coordinates use the same Y-up CAM frame and origin as Gerber and drill
// outputs ("auto": board origin when set, else lower-left of board outline).
// Imperial mode (CUST 0) writes 0.0001 in units; metric mode (CUST 1) writes
// 0.001 mm units. Pad rotations are integer counter-clockwise degrees (000-359).
globalThis.WaffleIPC356 = (() => {
  const VERSION = "1.0";
  const FORMAT = "IPC-D-356A";
  const F = () => globalThis.WaffleFabOutputs || (() => {
    throw Error("IPC-D-356 export needs the fabrication outputs module (fab-outputs.js).");
  })();

  // ---------------------------------------------------------------- text helpers
  const ascii = s => String(s ?? "").replace(/[\r\n\t]/g, " ").replace(/[^\x20-\x7e]/g, "?");
  const norm360 = a => {
    const r = ((Number(a) || 0) % 360 + 360) % 360;
    return Math.abs(r - 360) < 1e-9 ? 0 : r;
  };
  const naturalCompare = (a, b) => String(a).localeCompare(String(b), "en", {numeric: true});
  const posKey = at => Math.round(at[0] * 1e4) + "," + Math.round(at[1] * 1e4);
  const instTag = inst => inst != null ? String(inst) : "";
  const instPosKey = (at, inst) => instTag(inst) + "\0" + posKey(at);
  const spanKey = sp => Array.isArray(sp) ? sp[0] + ":" + sp[1] : "";
  const viaPosSpanKey = (at, sp, inst) => instTag(inst) + "\0" + posKey(at) + "\0" + spanKey(sp);
  const sourceKey = obj => obj?.sourceId != null ? instTag(obj.instance) + "\0" + obj.sourceId : null;
  const padKey = (ref, pin, at, inst) => instTag(inst) + "\0" + (ref || "") + "\0" + (pin || "") + "\0" + posKey(at);
  const refPinKey = (ref, pin) => ref && pin ? ref + "\0" + pin : null;
  const refPinLayerKey = (ref, pin, layer) => ref && pin ? ref + "\0" + pin + "\0" + layer : null;
  // Panel layer features retain unsuffixed f.ref (for Gerber X2) plus f.instance;
  // panel drills already suffix h.ref with _<instance>.
  const flashRef = f => f?.ref ? (f.instance != null ? f.ref + "_" + f.instance : f.ref) : "";
  const hitRef = h => h?.ref || "";
  const scopeNet = (net, inst) => {
    if (!net) return "";
    const s = String(net);
    return inst != null ? "B" + inst + "_" + s : s;
  };

  function sanitizeIdent(value, maxLen, label, truncated) {
    const clean = ascii(value).trim();
    if (!clean) return "";
    if (clean.length > maxLen) {
      truncated.add(label + " \"" + clean + "\" truncated to " + maxLen + " characters.");
      return clean.slice(0, maxLen);
    }
    return clean;
  }

  // Net names that fit directly in columns 4-17 without an NNAME alias:
  // 1..14 printable non-space ASCII chars, not reserved "N/C" or "NNAME<digits>".
  const DIRECT_NET = /^[\x21-\x7e]{1,14}$/;
  function needsAlias(name) {
    return !DIRECT_NET.test(name) || name === "N/C" || /^NNAME\d+$/.test(name);
  }

  // Pick-and-place DNP notes and polygon-pour notes are not relevant to bare-board test netlists.
  const NON_IPC356_NOTE = /^(?:Do-not-populate components are left out of the pick and place file:|Copper pours |Poured copper |Stored artwork was cleared around overlapping via-stack lands\.|\d+ imported copper regions? without an editable pour )/;

  // ---------------------------------------------------------------- geometry helpers (non-flash mask openings)
  function pointInRing(x, y, pts) {
    if (!Array.isArray(pts) || pts.length < 3) return false;
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  function pointInFlatRing(x, y, ring) {
    const n = ring ? ring.length : 0;
    if (n < 6) return false;
    let inside = false;
    for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
      const xi = ring[i], yi = ring[i + 1], xj = ring[j], yj = ring[j + 1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  function distToSegmentSq(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq <= 1e-18) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    const qx = ax + t * dx, qy = ay + t * dy;
    return (px - qx) * (px - qx) + (py - qy) * (py - qy);
  }

  function pointInPad(x, y, at, pad) {
    if (!at || !pad || !(pad.w > 0) || !(pad.h > 0)) return false;
    const dx = x - at[0], dy = y - at[1];
    if (pad.shape === "circle") {
      const r = pad.w / 2 + 1e-6;
      return dx * dx + dy * dy <= r * r;
    }
    const rad = -((pad.angle || 0) * Math.PI) / 180;
    const c = Math.cos(rad), s = Math.sin(rad);
    const lx = dx * c - dy * s, ly = dx * s + dy * c;
    return Math.abs(lx) <= pad.w / 2 + 1e-6 && Math.abs(ly) <= pad.h / 2 + 1e-6;
  }

  function buildMaskShape(f, o, FO) {
    if (f.polarity === "clear") return null;
    if (f.t === "flash") {
      const g = FO.plotPad(f, o);
      if (!g || !f.at) return null;
      const r = Math.hypot(g.w || 0, g.h || 0) / 2 + 1e-6;
      return {
        box: [f.at[0] - r, f.at[1] - r, f.at[0] + r, f.at[1] + r],
        contains: (x, y) => pointInPad(x, y, f.at, g)
      };
    }
    if (f.t === "region" && Array.isArray(f.points) && f.points.length >= 3) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of f.points) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
      }
      return {
        box: [minX - 1e-6, minY - 1e-6, maxX + 1e-6, maxY + 1e-6],
        contains: (x, y) => {
          if (!pointInRing(x, y, f.points)) return false;
          if (f.holes) for (const h of f.holes) if (pointInRing(x, y, h)) return false;
          return true;
        }
      };
    }
    if (f.t === "pour" && Array.isArray(f.rings) && f.rings.length) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const ring of f.rings) {
        for (let i = 0; i + 1 < ring.length; i += 2) {
          const rx = ring[i], ry = ring[i + 1];
          if (rx < minX) minX = rx;
          if (ry < minY) minY = ry;
          if (rx > maxX) maxX = rx;
          if (ry > maxY) maxY = ry;
        }
      }
      return {
        box: [minX - 1e-6, minY - 1e-6, maxX + 1e-6, maxY + 1e-6],
        contains: (x, y) => {
          let inside = false;
          for (const ring of f.rings) if (pointInFlatRing(x, y, ring)) inside = !inside;
          return inside;
        }
      };
    }
    if (f.t === "circle" && f.c && Number.isFinite(f.r)) {
      const half = (f.width || 0) / 2 + 1e-6;
      const outer = f.r + half;
      return {
        box: [f.c[0] - outer, f.c[1] - outer, f.c[0] + outer, f.c[1] + outer],
        contains: (x, y) => Math.abs(Math.hypot(x - f.c[0], y - f.c[1]) - f.r) <= half
      };
    }
    if (f.t === "stroke" && ((f.arc && f.arc.c && Number.isFinite(f.arc.r)) || (Array.isArray(f.points) && f.points.length >= 1))) {
      const half = (f.width || 0) / 2 + 1e-6;
      const halfSq = half * half;
      if (f.arc && f.arc.c && Number.isFinite(f.arc.r)) {
        const a = f.arc, outer = a.r + half;
        return {
          box: [a.c[0] - outer, a.c[1] - outer, a.c[0] + outer, a.c[1] + outer],
          contains: (x, y) => {
            if (Math.abs(Math.hypot(x - a.c[0], y - a.c[1]) - a.r) > half) return false;
            const sweep = globalThis.Waffle?.arcSweep ? globalThis.Waffle.arcSweep(a) : ((a.end ?? 0) - (a.start ?? 0));
            if (Math.abs(sweep) >= 360 - 1e-6) return true;
            const ang = Math.atan2(-(y - a.c[1]), x - a.c[0]) * 180 / Math.PI;
            const rel = sweep < 0 ? norm360((a.start ?? 0) - ang) : norm360(ang - (a.start ?? 0));
            return rel <= Math.abs(sweep) + 1e-3;
          }
        };
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of f.points) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
      }
      return {
        box: [minX - half, minY - half, maxX + half, maxY + half],
        contains: (x, y) => {
          if (f.points.length === 1) {
            const dx = x - f.points[0][0], dy = y - f.points[0][1];
            return dx * dx + dy * dy <= halfSq;
          }
          for (let i = 1; i < f.points.length; i++) {
            const a = f.points[i - 1], b = f.points[i];
            if (distToSegmentSq(x, y, a[0], a[1], b[0], b[1]) <= halfSq) return true;
          }
          return false;
        }
      };
    }
    return null;
  }

  function shapesContainAny(shapes, points) {
    if (!shapes.length) return false;
    for (const pt of points) {
      if (!pt) continue;
      const x = pt[0], y = pt[1];
      for (const s of shapes) {
        const b = s.box;
        if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) continue;
        if (s.contains(x, y)) return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------- export
  // build(project, requested, options) -> {name, content, stats, warnings, aliases, format, units, model}
  function build(project, requested, options = {}) {
    const FO = F();
    const model = options.model || FO.analyse(project, requested, {
      variant: options.variant,
      strictLayers: options.strictLayers,
      provenance: options.provenance,
      pourFill: "stored",
      pourCheck: false
    });
    const {model: _m, ...rest} = options;
    void _m;
    const units = options.units === "in" || options.units === "imperial" ? "in" : "mm";
    let dateOpt = rest.date;
    if (dateOpt != null && !(dateOpt instanceof Date)) {
      const parsedDate = new Date(dateOpt);
      if (Number.isFinite(parsedDate.getTime())) dateOpt = parsedDate;
    }
    const o = FO.settle({...rest, ...(dateOpt !== undefined ? {date: dateOpt} : {}), units});
    const doc = model.doc;
    const warnings = FO.warnings(model).filter(w => !NON_IPC356_NOTE.test(w));
    const truncated = new Set();
    const inch = units === "in";
    const scale = inch ? 10000 / 25.4 : 1000; // 0.0001 in (CUST 0) or 0.001 mm (CUST 1)
    const maxDimMm = inch ? 9999 * 0.00254 : 9.999;
    let clampedDims = 0;
    let slottedCount = 0;

    const origin = FO.originFor(model, o);
    const toCam = FO.projectCam(origin, mm => mm);
    const includeUnplated = options.includeUnplated !== false && options.includeMechanical !== false;
    const includeBuriedVias = options.includeBuriedVias !== false;

    function formatCoord(axis, mm) {
      let n = Math.round(mm * scale);
      if (Object.is(n, -0)) n = 0;
      if (!Number.isFinite(n) || Math.abs(n) > 999999) {
        throw Error("An IPC-D-356 coordinate (" + mm.toFixed(4) + " mm) exceeds the 6-digit format limit.");
      }
      return axis + (n < 0 ? "-" : "+") + String(Math.abs(n)).padStart(6, "0");
    }

    function formatDim(prefix, mm) {
      let n = Math.round(mm * scale);
      if (!Number.isFinite(n) || n < 0) n = 0;
      if (n > 9999) {
        clampedDims++;
        n = 9999;
      }
      return prefix + String(n).padStart(4, "0");
    }

    function formatRot(deg) {
      const r = Math.round(norm360(deg)) % 360;
      return "R" + String(r).padStart(3, "0");
    }

    // ---- solder mask openings (same policy as Gerber mask layers + non-flash openings)
    function makeMaskIndex(layerKey) {
      const bySource = new Set();
      const byViaPosSpan = new Set();
      const byRefPin = new Set();
      const byPos = new Set();
      const manualShapes = [];
      for (const f of model.layers.get(layerKey) || []) {
        if (f.polarity === "clear") continue;
        if (f.t === "flash") {
          if (!FO.plotPad(f, o)) continue;
          const sk = sourceKey(f);
          if (sk) bySource.add(sk);
          if (f.use === "via" && f.span) byViaPosSpan.add(viaPosSpanKey(f.at, f.span, f.instance));
          const rpk = refPinKey(flashRef(f), f.pin);
          if (rpk) byRefPin.add(rpk);
          byPos.add(instPosKey(f.at, f.instance));
          if (!f.mask && sk == null) {
            const shape = buildMaskShape(f, o, FO);
            if (shape) manualShapes.push(shape);
          }
        } else {
          const shape = buildMaskShape(f, o, FO);
          if (shape) manualShapes.push(shape);
        }
      }
      return {bySource, byViaPosSpan, byRefPin, byPos, manualShapes};
    }

    const topMask = makeMaskIndex("Top mask");
    const botMask = makeMaskIndex("Bottom mask");

    function isMaskOpen(maskIdx, obj, atPoints, ref, pin, isVia, span) {
      const sk = sourceKey(obj);
      if (sk != null) {
        if (maskIdx.bySource.has(sk)) return true;
        return shapesContainAny(maskIdx.manualShapes, atPoints);
      }
      if (isVia && span && maskIdx.byViaPosSpan.has(viaPosSpanKey(obj.at, span, obj.instance))) return true;
      if (!isVia) {
        const rpk = refPinKey(ref, pin);
        if (rpk && maskIdx.byRefPin.has(rpk)) return true;
      }
      for (const pt of atPoints) {
        if (pt && maskIdx.byPos.has(instPosKey(pt, obj.instance))) return true;
      }
      return shapesContainAny(maskIdx.manualShapes, atPoints);
    }

    // ---- copper flash index (for pad dimensions, offsets, and stacked microvia identity)
    const padFlashBySourceLayer = new Map();
    const padFlashByRefPinLayer = new Map();
    const padFlashByKey = new Map();
    const viaFlashBySourceLayer = new Map();
    const viaFlashByPosSpanLayer = new Map();
    const viaFlashByLayer = new Map();
    const anyFlashByPos = new Map();
    for (const layerKey of model.stack) {
      const viaMap = new Map();
      viaFlashByLayer.set(layerKey, viaMap);
      for (const f of model.layers.get(layerKey) || []) {
        if (f.t !== "flash" || !f.pad) continue;
        const ipk = instPosKey(f.at, f.instance);
        const sk = sourceKey(f);
        if (f.use === "via" || f.thermalVia) {
          if (sk != null && !viaFlashBySourceLayer.has(sk + "\0" + layerKey)) {
            viaFlashBySourceLayer.set(sk + "\0" + layerKey, f);
          }
          if (f.span) {
            const vpsk = viaPosSpanKey(f.at, f.span, f.instance) + "\0" + layerKey;
            if (!viaFlashByPosSpanLayer.has(vpsk)) viaFlashByPosSpanLayer.set(vpsk, f);
          }
          if (!viaMap.has(ipk)) viaMap.set(ipk, f);
          if (!anyFlashByPos.has(ipk)) anyFlashByPos.set(ipk, f);
        } else if (f.use === "pad") {
          const fRef = flashRef(f);
          if (sk != null && !padFlashBySourceLayer.has(sk + "\0" + layerKey)) {
            padFlashBySourceLayer.set(sk + "\0" + layerKey, f);
          }
          const rplk = refPinLayerKey(fRef, f.pin, layerKey);
          if (rplk && !padFlashByRefPinLayer.has(rplk)) padFlashByRefPinLayer.set(rplk, f);
          const k = padKey(fRef, f.pin, f.at, f.instance);
          if (!padFlashByKey.has(k)) padFlashByKey.set(k, f);
          if (!anyFlashByPos.has(ipk)) anyFlashByPos.set(ipk, f);
        }
      }
    }

    const lastLayer = model.stack.length - 1;
    const backdrillsBySource = new Map();
    const backdrillsByPosSpan = new Map();
    const backdrillsByPos = new Map();
    const addBackdrill = (map, key, side) => {
      let set = map.get(key);
      if (!set) { set = new Set(); map.set(key, set); }
      set.add(side);
    };
    for (const h of model.drills) {
      if (!h.backdrill) continue;
      const sk = sourceKey(h);
      if (sk != null) addBackdrill(backdrillsBySource, sk, h.backdrill);
      if (h.viaSpan) addBackdrill(backdrillsByPosSpan, viaPosSpanKey(h.at, h.viaSpan, h.instance), h.backdrill);
      if (sk == null && !h.viaSpan) addBackdrill(backdrillsByPos, instPosKey(h.at, h.instance), h.backdrill);
    }

    function backdrillSidesFor(hit, span) {
      const sk = sourceKey(hit);
      if (sk != null && backdrillsBySource.has(sk)) return backdrillsBySource.get(sk);
      const vpsk = viaPosSpanKey(hit.at, span, hit.instance);
      if (backdrillsByPosSpan.has(vpsk)) return backdrillsByPosSpan.get(vpsk);
      return backdrillsByPos.get(instPosKey(hit.at, hit.instance)) || null;
    }

    // Unified solder-mask access code:
    //   Dual-sided (A00): both open -> S0, top covered -> S1, bottom covered -> S2, both covered -> S3
    //   Top-only   (A01): top open -> S0, top covered -> S1
    //   Bottom-only(A02): bottom open -> S0, bottom covered -> S2
    //   Buried   (A03+): S3
    function maskCodeForSides(topReach, botReach, topOpen, botOpen) {
      if (topReach && botReach) {
        if (topOpen && botOpen) return "S0";
        if (!topOpen && botOpen) return "S1";
        if (topOpen && !botOpen) return "S2";
        return "S3";
      }
      if (topReach) return topOpen ? "S0" : "S1";
      if (botReach) return botOpen ? "S0" : "S2";
      return "S3";
    }

    function padDimsOf(flash) {
      if (!flash?.pad || !(flash.pad.w > 0) || !(flash.pad.h > 0)) return null;
      const g = flash.pad;
      const rot = g.shape === "circle" ? 0 : norm360(-g.angle);
      return {w: g.w, h: g.h, rot};
    }

    function slotDimsOf(hit) {
      if (!Array.isArray(hit.endpoints) || hit.endpoints.length < 2) return null;
      const c0 = toCam(hit.endpoints[0]), c1 = toCam(hit.endpoints[1]);
      const dx = c1[0] - c0[0], dy = c1[1] - c0[1];
      const dist = Math.hypot(dx, dy);
      if (!(dist > 1e-9)) return null;
      const rawDeg = Math.atan2(dy, dx) * 180 / Math.PI;
      let rot = ((rawDeg % 180) + 180) % 180;
      if (Math.abs(rot - 180) < 1e-9) rot = 0;
      return {w: dist + hit.d, h: hit.d, rot};
    }

    function findPadFlashOnLayer(hit, layerKey) {
      const sk = sourceKey(hit);
      if (sk != null) {
        const bySrc = padFlashBySourceLayer.get(sk + "\0" + layerKey);
        if (bySrc) return bySrc;
      }
      const hRef = hitRef(hit);
      const rplk = refPinLayerKey(hRef, hit.pin, layerKey);
      if (rplk) {
        const byRP = padFlashByRefPinLayer.get(rplk);
        if (byRP) return byRP;
      }
      return null;
    }

    function findViaFlash(hit, span) {
      const sk = sourceKey(hit);
      const layers = [model.stack[span[0]], model.stack[span[1]]];
      if (sk != null) {
        for (const l of layers) {
          const f = viaFlashBySourceLayer.get(sk + "\0" + l);
          if (f) return f;
        }
      }
      const vpsk = viaPosSpanKey(hit.at, span, hit.instance);
      for (const l of layers) {
        const f = viaFlashByPosSpanLayer.get(vpsk + "\0" + l);
        if (f) return f;
      }
      const ipk = instPosKey(hit.at, hit.instance);
      for (const l of layers) {
        const f = viaFlashByLayer.get(l)?.get(ipk);
        if (f) return f;
      }
      return anyFlashByPos.get(ipk) || null;
    }

    // ---- collect test points
    const rawRecords = [];
    const platedDrilledSources = new Set();
    const platedDrilledPadKeys = new Set();
    const unplatedDrilledSources = new Set();
    const unplatedDrilledPadKeys = new Set();
    const unplatedDrilledRefPins = new Set();
    const seenSmd = new Set();
    const stats = {
      records: 0, throughHole: 0, smd: 0, vias: 0,
      blindBuriedVias: 0, npth: 0, nets: 0, aliasedNets: 0, components: 0
    };
    const componentRefs = new Set();

    // 1. Drilled features (THT pads, through vias, blind/buried vias, NPTH holes)
    for (const hit of model.drills) {
      if (hit.backdrill) {
        options.plottedFeature?.(hit, false, "ipc356");
        continue;
      }
      const isVia = Boolean(hit.via || hit.thermalVia);
      const hRef = hitRef(hit);
      const sk = sourceKey(hit);
      const pk = padKey(hRef, hit.pin, hit.at, hit.instance);
      const slotDims = slotDimsOf(hit);

      if (!hit.plated) {
        if (!isVia) {
          if (sk != null) unplatedDrilledSources.add(sk);
          unplatedDrilledPadKeys.add(pk);
          const rpk = refPinKey(hRef, hit.pin);
          if (rpk) unplatedDrilledRefPins.add(rpk);
        }
        if (!includeUnplated) {
          options.plottedFeature?.(hit, false, "ipc356");
          continue;
        }
        const ref = sanitizeIdent(hRef, 6, "Reference designator", truncated);
        const pin = ref ? sanitizeIdent(hit.pin, 4, "Pin number", truncated) : "";
        const topFlash = findPadFlashOnLayer(hit, "Top");
        const botFlash = findPadFlashOnLayer(hit, "Bottom");
        const [cx, cy] = toCam(hit.at);
        const topOpen = isMaskOpen(topMask, hit, topFlash ? [topFlash.at, hit.at] : [hit.at], hRef, hit.pin, false, null);
        const botOpen = isMaskOpen(botMask, hit, botFlash ? [botFlash.at, hit.at] : [hit.at], hRef, hit.pin, false, null);
        // 367 represents the unplated mechanical hole strictly as N/C (A00).
        // Any outer-layer copper lands on Top/Bottom are emitted separately as 327 (A01/A02).
        rawRecords.push({
          code: "367",
          net: "",
          ref, pin,
          midpoint: false,
          drillMm: hit.d,
          plated: false,
          access: "A00",
          xMm: cx, yMm: cy,
          padW: slotDims?.w ?? null,
          padH: slotDims?.h ?? null,
          rotDeg: slotDims?.rot ?? null,
          mask: maskCodeForSides(true, true, topOpen, botOpen),
          isVia: false
        });
        if (slotDims) slottedCount++;
        if (ref) componentRefs.add(ref);
        stats.npth++;
        options.plottedFeature?.(hit, true, "ipc356");
        continue;
      }

      if (!isVia) {
        if (sk != null) platedDrilledSources.add(sk);
        platedDrilledPadKeys.add(pk);
      }

      const span = hit.span || [0, lastLayer];
      const bd = isVia ? backdrillSidesFor(hit, span) : null;
      const topReach = span[0] === 0 && !bd?.has("top");
      const botReach = span[1] === lastLayer && !bd?.has("bottom");
      const isThrough = span[0] === 0 && span[1] === lastLayer;
      const isBuried = !topReach && !botReach;

      if (isBuried && !includeBuriedVias) {
        options.plottedFeature?.(hit, false, "ipc356");
        continue;
      }

      // Access code: A00 both sides, A01 top, A02 bottom, A03+ internal layer for buried vias.
      let access;
      if (topReach && botReach) access = "A00";
      else if (topReach) access = "A01";
      else if (botReach) access = "A02";
      else access = "A" + String(Math.min(99, span[0] + 2)).padStart(2, "0");

      const code = isThrough ? "317" : "307";
      const ref = isVia ? "VIA" : sanitizeIdent(hRef, 6, "Reference designator", truncated);
      const pin = isVia || !ref ? "" : sanitizeIdent(hit.pin, 4, "Pin number", truncated);

      let flash = null, topFlash = null, botFlash = null;
      if (isVia) {
        flash = findViaFlash(hit, span);
      } else {
        topFlash = findPadFlashOnLayer(hit, "Top");
        botFlash = findPadFlashOnLayer(hit, "Bottom");
        flash = (topReach && topFlash) || (botReach && botFlash) || topFlash || botFlash
          || padFlashByKey.get(pk)
          || anyFlashByPos.get(instPosKey(hit.at, hit.instance)) || null;
      }
      const dims = padDimsOf(flash) || slotDims;
      const [cx, cy] = toCam(hit.at);
      const topOpen = topReach && isMaskOpen(topMask, hit, topFlash ? [topFlash.at, hit.at] : [hit.at], hRef, hit.pin, isVia, span);
      const botOpen = botReach && isMaskOpen(botMask, hit, botFlash ? [botFlash.at, hit.at] : [hit.at], hRef, hit.pin, isVia, span);

      rawRecords.push({
        code,
        net: scopeNet(hit.net, hit.instance),
        ref, pin,
        midpoint: isVia,
        drillMm: hit.d,
        plated: true,
        access,
        xMm: cx, yMm: cy,
        padW: dims?.w ?? null,
        padH: dims?.h ?? null,
        rotDeg: dims?.rot ?? null,
        mask: maskCodeForSides(topReach, botReach, topOpen, botOpen),
        isVia
      });
      if (slotDims) slottedCount++;
      if (isVia) {
        if (isThrough) stats.vias++;
        else stats.blindBuriedVias++;
      } else {
        if (ref) componentRefs.add(ref);
        stats.throughHole++;
      }
      options.plottedFeature?.(hit, true, "ipc356");
    }

    // 2. SMD pads & outer-layer copper lands of unplated holes on Top (A01) and Bottom (A02)
    for (const [layerKey, access] of [["Top", "A01"], ["Bottom", "A02"]]) {
      const isTop = layerKey === "Top";
      const maskIdx = isTop ? topMask : botMask;
      for (const f of model.layers.get(layerKey) || []) {
        if (f.t !== "flash" || f.use !== "pad" || f.thermalVia) continue;
        const fRef = flashRef(f);
        const sk = sourceKey(f);
        const k = padKey(fRef, f.pin, f.at, f.instance);
        if (sk != null && platedDrilledSources.has(sk)) continue;
        if (platedDrilledPadKeys.has(k)) continue;
        if (f.fn === "ComponentPad") {
          const rpk = refPinKey(fRef, f.pin);
          const isUnplatedLand = (sk != null && unplatedDrilledSources.has(sk))
            || unplatedDrilledPadKeys.has(k)
            || (rpk != null && unplatedDrilledRefPins.has(rpk));
          if (!isUnplatedLand) continue;
        }
        const smdKey = layerKey + "\0" + (sk != null ? "s:" + sk : k);
        if (seenSmd.has(smdKey)) continue;
        seenSmd.add(smdKey);

        const dims = padDimsOf(f);
        if (!dims) {
          options.plottedFeature?.(f, false, layerKey);
          continue;
        }
        const open = isMaskOpen(maskIdx, f, [f.at], fRef, f.pin, false, null);
        const mask = maskCodeForSides(isTop, !isTop, open, open);
        const ref = sanitizeIdent(fRef, 6, "Reference designator", truncated);
        const pin = ref ? sanitizeIdent(f.pin, 4, "Pin number", truncated) : "";
        const [cx, cy] = toCam(f.at);

        rawRecords.push({
          code: "327",
          net: scopeNet(f.net, f.instance),
          ref, pin,
          midpoint: false,
          drillMm: null,
          plated: false,
          access,
          xMm: cx, yMm: cy,
          padW: dims.w,
          padH: dims.h,
          rotDeg: dims.rot,
          mask,
          isVia: false
        });
        if (ref) componentRefs.add(ref);
        stats.smd++;
        options.plottedFeature?.(f, true, layerKey);
      }
    }

    // ---- net alias mapping (P  NNAME<nnnn> for names > 14 chars or non-token chars; <= 80 cols)
    const distinctNets = [...new Set(rawRecords.map(r => r.net).filter(Boolean))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const occupied = new Set(distinctNets);
    const usedAliasValues = new Set(distinctNets.filter(n => !needsAlias(n)));
    const netToField = new Map();
    const aliases = {};
    let aliasSeq = 0;

    for (const net of distinctNets) {
      if (!needsAlias(net)) {
        netToField.set(net, net);
        continue;
      }
      let token;
      do {
        aliasSeq++;
        token = "NNAME" + String(aliasSeq).padStart(4, "0");
      } while (occupied.has(token));
      occupied.add(token);
      netToField.set(net, token);

      const maxFull = 80 - (3 + token.length + 1); // 67 chars for NNAME0001..NNAME9999
      const rawAscii = ascii(net);
      let candidate = rawAscii.length > maxFull ? rawAscii.slice(0, maxFull) : rawAscii;
      let disambiguated = false;
      if (usedAliasValues.has(candidate)) {
        let suffixSeq = 2;
        do {
          const suffix = "~" + suffixSeq++;
          candidate = rawAscii.slice(0, Math.max(1, maxFull - suffix.length)) + suffix;
        } while (usedAliasValues.has(candidate));
        disambiguated = true;
      }
      usedAliasValues.add(candidate);
      if (rawAscii.length > maxFull) {
        truncated.add("Net name \"" + rawAscii + "\" exceeded the 80-column IPC-D-356A P NNAME limit and was shortened to \"" + candidate + "\".");
      } else if (disambiguated) {
        truncated.add("Net name \"" + rawAscii + "\" collided after ASCII normalization and was disambiguated as \"" + candidate + "\".");
      }
      aliases[token] = candidate;
    }

    stats.nets = distinctNets.length;
    stats.aliasedNets = Object.keys(aliases).length;
    stats.components = componentRefs.size;
    stats.records = rawRecords.length;

    // ---- deterministic ordering
    const codeOrder = {"317": 0, "327": 1, "307": 2, "367": 3};
    rawRecords.sort((a, b) => {
      const aNC = !a.net, bNC = !b.net;
      if (aNC !== bNC) return aNC ? 1 : -1;
      if (a.net !== b.net) return a.net < b.net ? -1 : 1;
      if (a.code !== b.code) return (codeOrder[a.code] ?? 9) - (codeOrder[b.code] ?? 9);
      if (a.isVia !== b.isVia) return a.isVia ? 1 : -1;
      const rc = naturalCompare(a.ref, b.ref);
      if (rc) return rc;
      const pc = naturalCompare(a.pin, b.pin);
      if (pc) return pc;
      if (a.xMm !== b.xMm) return a.xMm - b.xMm;
      if (a.yMm !== b.yMm) return a.yMm - b.yMm;
      if (a.access !== b.access) return a.access < b.access ? -1 : 1;
      const ad = a.drillMm ?? -1, bd = b.drillMm ?? -1;
      if (ad !== bd) return ad - bd;
      const aw = a.padW ?? -1, bw = b.padW ?? -1;
      if (aw !== bw) return aw - bw;
      const ah = a.padH ?? -1, bh = b.padH ?? -1;
      if (ah !== bh) return ah - bh;
      if (a.mask !== b.mask) return a.mask < b.mask ? -1 : 1;
      return (a.rotDeg ?? -1) - (b.rotDeg ?? -1);
    });

    // ---- emit lines
    const jobName = ascii(doc.name || "Board").trim().slice(0, 73) || "Board";
    const out = [
      ("C  " + FORMAT + " Bare-Board Test Netlist").slice(0, 80),
      ("C  Generated by Waffle " + VERSION + " on " + FO.isoDate(o.date)).slice(0, 80),
      ("C  Board: " + ascii(doc.name || "Board")).slice(0, 80),
      ("C  Origin: " + FO.originText(model, o, 2) + ", viewed from the top, Y up").slice(0, 80),
      "P  JOB " + jobName,
      "P  CODE 00",
      "P  UNITS CUST " + (inch ? "0" : "1"),
      "P  DIM N",
      "P  VER " + FORMAT,
      "P  IMAGE PRIMARY"
    ];

    for (const [token, full] of Object.entries(aliases)) {
      out.push("P  " + token + " " + full);
    }

    for (const r of rawRecords) {
      const netField = (r.net ? netToField.get(r.net) : "N/C").padEnd(14, " ").slice(0, 14);
      const refField = r.ref.padEnd(6, " ").slice(0, 6);
      const hyph = r.pin ? "-" : " ";
      const pinField = r.pin.padEnd(4, " ").slice(0, 4);
      const mid = r.midpoint ? "M" : " ";
      const hole = r.drillMm != null ? formatDim("D", r.drillMm) + (r.plated ? "P" : "U") : "      ";
      const xy = formatCoord("X", r.xMm) + formatCoord("Y", r.yMm);
      const pad = r.padW != null && r.padH != null
        ? formatDim("X", r.padW) + formatDim("Y", r.padH) + formatRot(r.rotDeg || 0)
        : "              ";
      const line = r.code + netField + "   " + refField + hyph + pinField + mid + hole + r.access + xy + pad + " " + r.mask + "      ";
      if (line.length !== 80) throw Error("Internal IPC-D-356 column alignment error (" + line.length + " chars).");
      out.push(line);
    }

    out.push("999");

    if (slottedCount) {
      warnings.push(slottedCount + " slotted hole" + (slottedCount === 1 ? " is" : "s are") +
        " represented by center coordinate, cutter diameter, and bounding extents in IPC-D-356A.");
    }
    if (clampedDims) {
      warnings.push(clampedDims + " pad or hole dimension" + (clampedDims === 1 ? "" : "s") +
        " exceeded the 4-digit IPC-D-356 limit (" + maxDimMm.toFixed(3) + " mm) and " +
        (clampedDims === 1 ? "was" : "were") + " clamped to 9999.");
    }
    for (const m of truncated) warnings.push(m);

    const stem = o.fileStem ? FO.baseName(o.fileStem) : FO.baseName(doc.name);
    return {
      name: stem + ".d356",
      content: out.join("\r\n") + "\r\n",
      stats,
      warnings,
      aliases,
      format: FORMAT,
      units,
      model
    };
  }

  // ---------------------------------------------------------------- parser & validator
  // parse(text) -> {comments, parameters, aliases, records, eof}
  function parse(text) {
    const rawLines = String(text ?? "").split(/\r?\n/);
    // Drop a single trailing empty string from a final line terminator.
    if (rawLines.length && rawLines[rawLines.length - 1] === "") rawLines.pop();
    const comments = [];
    const parameters = {job: null, code: null, units: null, unitCode: null, ver: null, image: null, dim: null, raw: []};
    const aliases = {};
    const records = [];
    let eof = false;
    let eofLine = -1;

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      const lineNo = i + 1;
      if (!line) continue;
      if (line.startsWith("C")) {
        comments.push({line: lineNo, text: line.slice(3)});
        continue;
      }
      if (line.startsWith("P")) {
        parameters.raw.push({line: lineNo, text: line});
        // Preserve leading and trailing spaces in NNAME aliases verbatim from the raw line.
        const mAlias = /^P  (NNAME\d+) (.+)$/.exec(line);
        if (mAlias) {
          aliases[mAlias[1]] = mAlias[2];
          continue;
        }
        const body = line.slice(1).trim();
        const mUnits = /^UNITS\s+CUST\s+([01])$/.exec(body);
        if (mUnits) {
          parameters.unitCode = mUnits[1];
          parameters.units = mUnits[1] === "0" ? "in" : "mm";
          continue;
        }
        const mCode = /^CODE\s+(\S+)$/.exec(body);
        if (mCode) { parameters.code = mCode[1]; continue; }
        const mJob = /^JOB\s+(.+)$/.exec(body);
        if (mJob) { parameters.job = mJob[1].trim(); continue; }
        const mVer = /^VER\s+(.+)$/.exec(body);
        if (mVer) { parameters.ver = mVer[1].trim(); continue; }
        const mImg = /^IMAGE\s+(.+)$/.exec(body);
        if (mImg) { parameters.image = mImg[1].trim(); continue; }
        const mDim = /^DIM\s+(.+)$/.exec(body);
        if (mDim) { parameters.dim = mDim[1].trim(); continue; }
        continue;
      }
      if (/^999\s*$/.test(line)) {
        eof = true;
        eofLine = lineNo;
        continue;
      }
      const op = line.slice(0, 3);
      if (op === "307" || op === "317" || op === "327" || op === "367") {
        const factor = parameters.unitCode === "0" ? 0.00254 : 0.001;
        const netRaw = line.slice(3, 17).trim();
        const noConnect = netRaw === "N/C";
        const net = noConnect ? null : (Object.hasOwn(aliases, netRaw) ? aliases[netRaw] : netRaw);
        const ref = line.slice(20, 26).trim();
        const hasHyphen = line[26] === "-";
        const pin = line.slice(27, 31).trim();
        const midpoint = line[31] === "M";
        const holeField = line.slice(32, 38);
        const holeMatch = /^D(\d{4})([PU])$/.exec(holeField);
        const drill = holeMatch ? {raw: Number(holeMatch[1]), mm: Number(holeMatch[1]) * factor, plated: holeMatch[2] === "P"} : null;
        const access = line.slice(38, 41);
        const xMatch = /^X([ +-]\d{6})$/.exec(line.slice(41, 49));
        const yMatch = /^Y([ +-]\d{6})$/.exec(line.slice(49, 57));
        const pxMatch = /^X(\d{4})$/.exec(line.slice(57, 62));
        const pyMatch = /^Y(\d{4})$/.exec(line.slice(62, 67));
        const rotMatch = /^R(\d{3})$/.exec(line.slice(67, 71));
        const mask = line.slice(72, 74).trim();
        records.push({
          line: lineNo,
          length: line.length,
          raw: line,
          code: op,
          netRaw,
          net,
          noConnect,
          ref,
          isVia: ref === "VIA" && !pin,
          hasHyphen,
          pin,
          midpoint,
          drill,
          access,
          x: xMatch ? {raw: Number(xMatch[1]), mm: Number(xMatch[1]) * factor} : null,
          y: yMatch ? {raw: Number(yMatch[1]), mm: Number(yMatch[1]) * factor} : null,
          padX: pxMatch ? {raw: Number(pxMatch[1]), mm: Number(pxMatch[1]) * factor} : null,
          padY: pyMatch ? {raw: Number(pyMatch[1]), mm: Number(pyMatch[1]) * factor} : null,
          rotation: rotMatch ? Number(rotMatch[1]) : null,
          mask
        });
      }
    }

    return {comments, parameters, aliases, records, eof, eofLine};
  }

  // check(text) -> {ok, errors, warnings, counts, parsed}
  function check(text) {
    const errors = [];
    const warnings = [];
    const s = String(text ?? "");
    if (!s.trim()) {
      return {ok: false, errors: ["IPC-D-356 content is empty."], warnings, counts: {records: 0}, parsed: null};
    }
    if (/[^\x09\x0a\x0d\x20-\x7e]/.test(s)) {
      errors.push("IPC-D-356 file contains non-ASCII or control characters.");
    }
    const rawLines = s.split(/\r?\n/);
    if (rawLines.length && rawLines[rawLines.length - 1] === "") rawLines.pop();
    const parsed = parse(s);

    if (!parsed.parameters.job) errors.push("Missing required P  JOB parameter record.");
    if (parsed.parameters.code !== "00") errors.push("Missing or invalid P  CODE 00 parameter record.");
    if (parsed.parameters.unitCode !== "0" && parsed.parameters.unitCode !== "1") {
      errors.push("Missing or invalid P  UNITS CUST 0/1 parameter record.");
    }
    if (!parsed.eof) errors.push("Missing required 999 end-of-file record.");

    // Check duplicate NNAME declarations, 80-column limits, and record order relative to 999.
    const declaredAliases = new Map();
    let seenData = false;
    let seenEof = false;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i], lineNo = i + 1;
      if (!line) continue;
      if (seenEof) errors.push("Line " + lineNo + ": content found after 999 end-of-file record.");
      if (/^999\s*$/.test(line)) { seenEof = true; continue; }
      if (line.startsWith("C")) {
        if (line.length > 80) errors.push("Line " + lineNo + ": comment record length is " + line.length + " (must be <= 80).");
        if (!line.startsWith("C  ") && line !== "C") warnings.push("Line " + lineNo + ": comment record should begin with \"C  \".");
        continue;
      }
      if (line.startsWith("P")) {
        if (line.length > 80) errors.push("Line " + lineNo + ": parameter record length is " + line.length + " (must be <= 80).");
        if (seenData) errors.push("Line " + lineNo + ": parameter record appears after test data records.");
        if (!line.startsWith("P  ")) errors.push("Line " + lineNo + ": parameter record must begin with \"P  \".");
        const mAlias = /^P  (NNAME\d+) (.+)$/.exec(line);
        if (mAlias) {
          if (declaredAliases.has(mAlias[1]) && declaredAliases.get(mAlias[1]) !== mAlias[2]) {
            errors.push("Line " + lineNo + ": conflicting duplicate alias " + mAlias[1] + ".");
          }
          declaredAliases.set(mAlias[1], mAlias[2]);
        }
        continue;
      }
      const op = line.slice(0, 3);
      if (op !== "307" && op !== "317" && op !== "327" && op !== "367") {
        errors.push("Line " + lineNo + ": unrecognised IPC-D-356 record \"" + op + "\".");
        continue;
      }
      seenData = true;
      if (line.length !== 80) {
        errors.push("Line " + lineNo + ": test record length is " + line.length + " (must be 80).");
        continue;
      }
      if (line.slice(17, 20) !== "   ") errors.push("Line " + lineNo + ": columns 18-20 must be blank.");
      const pinField = line.slice(27, 31).trim();
      if (pinField && line[26] !== "-") errors.push("Line " + lineNo + ": column 27 must be '-' when pin is present.");
      if (!pinField && line[26] !== " ") errors.push("Line " + lineNo + ": column 27 must be blank when pin is absent.");
      if (line[31] !== " " && line[31] !== "M") errors.push("Line " + lineNo + ": column 32 midpoint flag must be 'M' or blank.");
      const hole = line.slice(32, 38);
      if (op === "327") {
        if (hole !== "      ") errors.push("Line " + lineNo + ": SMD record (327) columns 33-38 must be blank.");
      } else if (!/^D\d{4}[PU]$/.test(hole)) {
        errors.push("Line " + lineNo + ": columns 33-38 \"" + hole + "\" must match DxxxxP or DxxxxU.");
      } else if (op === "367" && hole[5] !== "U") {
        errors.push("Line " + lineNo + ": NPTH record (367) must be unplated (U).");
      }
      const access = line.slice(38, 41);
      if (!/^A\d{2}$/.test(access)) errors.push("Line " + lineNo + ": invalid access code \"" + access + "\" in columns 39-41.");
      else if (op === "327" && access !== "A01" && access !== "A02") {
        errors.push("Line " + lineNo + ": SMD record (327) must use A01 or A02 access code, got " + access + ".");
      }
      if (!/^X[ +-]\d{6}$/.test(line.slice(41, 49))) errors.push("Line " + lineNo + ": invalid X coordinate in columns 42-49.");
      if (!/^Y[ +-]\d{6}$/.test(line.slice(49, 57))) errors.push("Line " + lineNo + ": invalid Y coordinate in columns 50-57.");
      const padBox = line.slice(57, 71);
      if (op === "327") {
        if (!/^X\d{4}Y\d{4}R\d{3}$/.test(padBox)) errors.push("Line " + lineNo + ": SMD record (327) missing X/Y dimensions or rotation in columns 58-71.");
      } else if (padBox !== "              " && !/^X\d{4}Y\d{4}R\d{3}$/.test(padBox)) {
        errors.push("Line " + lineNo + ": invalid pad dimensions/rotation \"" + padBox + "\" in columns 58-71.");
      }
      if (padBox !== "              ") {
        const rot = Number(line.slice(68, 71));
        if (!(rot >= 0 && rot <= 359)) errors.push("Line " + lineNo + ": rotation " + rot + " out of 000-359 range.");
      }
      if (line[71] !== " ") errors.push("Line " + lineNo + ": column 72 must be blank.");
      if (!/^S[0123]$/.test(line.slice(72, 74))) errors.push("Line " + lineNo + ": invalid solder mask code \"" + line.slice(72, 74) + "\" in columns 73-74.");
      if (line.slice(74, 80) !== "      ") errors.push("Line " + lineNo + ": columns 75-80 must be blank.");

      const netRaw = line.slice(3, 17).trim();
      if (!netRaw) errors.push("Line " + lineNo + ": signal name in columns 4-17 is empty.");
      if (/^NNAME\d+$/.test(netRaw) && !declaredAliases.has(netRaw)) {
        errors.push("Line " + lineNo + ": net alias " + netRaw + " was not declared by a P  NNAME record.");
      }
    }

    const counts = {
      records: parsed.records.length,
      r307: parsed.records.filter(r => r.code === "307").length,
      r317: parsed.records.filter(r => r.code === "317").length,
      r327: parsed.records.filter(r => r.code === "327").length,
      r367: parsed.records.filter(r => r.code === "367").length,
      aliases: Object.keys(parsed.aliases).length,
      nets: new Set(parsed.records.filter(r => !r.noConnect && r.net).map(r => r.net)).size
    };

    return {ok: errors.length === 0, errors, warnings, counts, parsed};
  }

  // ---------------------------------------------------------------- editor direct action
  let host = null;
  async function exportAction() {
    if (!host) return;
    try {
      const p = host.project(), d = host.doc?.(), revision = host.revision?.();
      const doc = d?.kind === "pcb" ? d : p?.documents?.find(x => x.kind === "pcb");
      if (!doc) { host.info("Open a board layout first."); return; }
      const FO = F();
      let file, stats, exportWarnings = [];
      if (globalThis.WaffleTranslatorClient || globalThis.WaffleLazy) {
        const client = globalThis.WaffleTranslatorClient || await globalThis.WaffleLazy.need("WaffleTranslatorClient");
        const r = await client.export("ipc356", p, {
          documentId: doc.id,
          date: new Date().toISOString(),
          fileStem: FO.defaultStem(p, doc),
          provenance: globalThis.WaffleImportReports?.provenance()
        });
        if (host.project() !== p || revision !== host.revision?.()) throw Error("The project changed. Export the IPC-D-356 netlist again.");
        file = r.files[0];
        stats = r.details.stats;
        exportWarnings = [...new Set([...(r.details.warnings || []), ...(r.details.check?.warnings || [])])];
      } else {
        const r = build(p, doc, {fileStem: FO.defaultStem(p, doc)});
        const c = check(r.content);
        if (!c.ok) throw Error("The IPC-D-356A format check failed. " + c.errors.slice(0, 3).join(" "));
        file = {name: r.name, text: r.content};
        stats = r.stats;
        exportWarnings = [...new Set([...(r.warnings || []), ...c.warnings])];
      }
      if (await host.exportFile(file.name, file.text, {manufacturing: true}) === false) return;
      const warnNote = exportWarnings.length
        ? " " + exportWarnings.length + " warning" + (exportWarnings.length === 1 ? "" : "s") + ": " + exportWarnings[0]
        : "";
      host.info("Exported " + file.name + " (" + stats.records + " test points, " + stats.nets + " nets)." + warnNote);
    } catch (e) { host.info(e.message); }
  }
  function attach(h) {
    host = h;
    h.registerAction("export-ipc356", exportAction);
  }
  globalThis.WaffleNavCommon?.ready?.(attach);

  return Object.freeze({VERSION, FORMAT, build, parse, check, attach});
})();
