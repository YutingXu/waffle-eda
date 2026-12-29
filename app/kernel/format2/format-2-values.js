"use strict";
// The native byte model uses physical units. The current editor still uses mm and degrees.
globalThis.WaffleFormat2Values = (() => {
  const U = globalThis.WaffleFormat2Units, TURN = 360 * U.NDEG_PER_DEG, HALF = TURN / 2;
  const lengths = new Set([
    "x", "y", "z", "w", "h", "r", "grid", "width", "height", "size", "fontWidth", "radius", "diameter", "thickness",
    "drill", "drillX", "drillY", "slot", "slotLength", "pitch", "step", "offset", "spacing", "length",
    "clearance", "boardClearance", "maskExpansion", "pasteExpansion", "coverlayExpansion",
    "holeMin", "setbackMin", "setbackMax", "gap", "gapMin", "gapMax", "gapPreferred", "maxUncoupled",
    "widthMin", "widthMax", "widthPreferred", "powerWidth", "conductorWidth", "reliefAirGap", "reliefConductorWidth",
    "neckWidth", "airGap", "expansion", "strokeWidth", "hatchPitch", "hatchWidth", "minPrimLength", "margin",
    "bendKeepout", "minWeb", "minStackRun", "stiffenerGap", "transition", "dz", "minZ", "maxZ",
  ]);
  const vectors = new Set([
    "at", "offset", "centre", "center", "c", "a", "b", "bounds", "outline", "points", "refAt", "valueAt",
    "origin", "position", "start", "end", "poly", "rings", "courtyard", "controlPoints", "path", "box",
  ]);
  const clockwise = new Set(["angle", "hatchAngle", "cornerAngle", "slotAngle"]);
  const scalar = new Set([
    "opacity", "roundrectRadiusRatio", "islandAreaThreshold", "dk", "df",
    "tempRise", "infiniteScale",
  ]);
  const stackupScalar = new Set([
    "dkFreq", "resinPct", "rq", "rz", "topRq", "bottomRq", "hurayRadius",
    "hurayN", "hurayAhex", "sr", "rfLossFactor", "conductivity", "freq", "fGHz",
  ]);
  const STACKUP_OWNERS = new Set(["stackup", "impedanceProfiles", "roughness", "dkTable"]);
  const STACKUP_LAYER_TYPES = new Set(["Signal", "Plane", "Dielectric", "Solder Mask", "Overlay", "Surface Finish", "Coverlay", "Adhesive", "Stiffener"]);
  const isLayerRecord = (v, pathLen) => pathLen === 0 && jsonObject(v) && STACKUP_LAYER_TYPES.has(v.type) && v.thickness !== undefined;
  const geometryOwners = new Set([
    "value", "sheet", "clip", "crop", "ink", "regionShape", "pathArc", "arc", "body", "bodies3d",
    "symbol", "footprint", "stackup", "padStack", "boardShape", "pcbDrawing", "schDrawing",
    "drawing", "panel", "cells", "options", "outputs", "rules", "list", "designator", "boardLabels", "hiddenBoardLabels", "view",
    "shape", "shapes", "outline", "cutouts", "contours", "solids", "holes", "segments", "layers",
  ]);
  function nativeField(kind, path) {
    // The same names used by the native unit projection constrain the admitted physical tokens.
    // Crossing an unrecognized owner ends this projection, including explicit extension keys.
    const names = path.filter(key => typeof key === "string");
    if (!names.length || names.some(key => key.startsWith("x-"))) return;
    const key = names.pop();
    if (names.some(name => !geometryOwners.has(name))) return;
    if (kind === "widget" && path[0] === "widget") return;
    if (lengths.has(key) || clockwise.has(key) || vectors.has(key) ||
        key === "rotation" || key === "sweep" || key === "bendAngle" || (kind === "math" && key === "em")) return "integer";
  }
  // A typed decimal member distinguishes legacy author values whose field accepts either text or number.
  const NUMBER = "$number", LITERAL = "$literal";
  const jsonObject = v => !!v && typeof v === "object" && !Array.isArray(v);
  const reserved = v => Object.hasOwn(v, NUMBER) || Object.hasOwn(v, LITERAL);

  // path is the encoder's own list, a step pushed on the way in and popped on the way out: a residual gets a copy, unless it reads
  // the path at once (numberOnly).
  function physical(value, kind, path, onResidual) {
    if (kind === "length" && typeof value === "number") {
      const scaled = value * U.NM_PER_MM, exact = Math.round(scaled);
      if (Number.isSafeInteger(exact) && U.mm(exact) === value) return exact || 0;
      // Clear of a tie, the double rounds as its decimal does; only a residual needs the decimal's exact fraction.
      if ((!onResidual || onResidual.numberOnly) && Math.abs(exact) < 2 ** 36 && Math.abs(Math.abs(scaled - exact) - .5) > 1e-3) {
        onResidual?.(onResidual.numberOnly ? path : path.slice(), null, "nm", exact || 0, value, kind);
        return exact || 0;
      }
    }
    const result = U.quantity(value, kind);
    if (result.residual && onResidual) onResidual(path.slice(), result.residual, kind === "length" ? "nm" : "nanodeg", result.value, value, kind);
    return result.value;
  }
  function mapVector(value, kind, path, onResidual) {
    const n = value.length, out = new Array(n);
    for (let i = 0; i < n; i++) {
      const part = value[i];
      path.push(i);
      out[i] = Array.isArray(part) ? mapVector(part, kind, path, onResidual) : typeof part === "number" ? physical(part, kind, path, onResidual) : part;
      path.pop();
    }
    return out;
  }
  // A bend's angle is a fold, not an orientation: +90 folds up and -90 down. `angle` is stored as every clockwise angle
  // is, in [0, 360), where a fold of up to half a turn keeps its direction; bendAngle, signed, says which way a half turn
  // goes and counts only beside one. A reader without it folds a half turn up.
  function encodeFold(bend, stored) {
    if (stored.angle === HALF && bend.angle < 0) stored.bendAngle = -HALF;
    return stored;
  }
  function decodeFold(stored, bend) {
    if (!jsonObject(stored) || typeof stored.angle !== "number") return bend;
    const down = stored.angle < HALF || stored.angle === HALF && stored.bendAngle === -HALF;
    bend.angle = U.degrees(down ? -stored.angle : TURN - stored.angle) || 0;
    delete bend.bendAngle;
    return bend;
  }
  const arcShape = v => v.kind === "arc" && Array.isArray(v.c) && typeof v.r === "number";
  function encode(value, key = "", path = [], onResidual, geometry = true, stackup = false) {
    if (key.length >= 2 && key.charCodeAt(0) === 120 && key.charCodeAt(1) === 45) return value;
    if (typeof value === "number") {
      if (geometry && lengths.has(key)) return physical(value, "length", path, onResidual);
      if (geometry && clockwise.has(key)) return physical(value, "clockwise", path, onResidual);
      if (geometry && (key === "sweep" || key === "bendAngle")) return physical(value, "sweep", path, onResidual);
      if (geometry && (scalar.has(key) || (stackup && stackupScalar.has(key)))) return U.decimal(value);
      if (Number.isSafeInteger(value)) return value || 0;
      return {[NUMBER]: U.decimal(value)};
    }
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      if (geometry && vectors.has(key)) return mapVector(value, "length", path, onResidual);
      if (geometry && key === "rotation") return mapVector(value, "angle", path, onResidual);
      const nextStackup = stackup || STACKUP_OWNERS.has(key);
      const folds = geometry && stackup && key === "bends";
      const n = value.length, out = new Array(n);
      for (let index = 0; index < n; index++) {
        const part = value[index];
        path.push(index);
        const result = encode(part, "", path, onResidual, geometry, nextStackup);
        path.pop();
        out[index] = folds && jsonObject(part) ? encodeFold(part, result) : result;
      }
      return out;
    }
    const nextStackup = stackup || STACKUP_OWNERS.has(key) || isLayerRecord(value, path.length);
    const result = Object.create(null);
    const arc = geometry && arcShape(value) && typeof value.start === "number" && typeof value.end === "number" && typeof value.ccw === "boolean";
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i], part = value[name];
      if (part === undefined || arc && (name === "start" || name === "end" || name === "ccw")) continue;
      path.push(name);
      result[name] = encode(part, name, path, onResidual, geometry, nextStackup);
      path.pop();
    }
    if (arc) {
      const direction = value.ccw ? 1 : -1;
      const delta = (direction * (value.end - value.start) % 360 + 360) % 360;
      result.start = physical(value.start, "angle", [...path, "start"], onResidual);
      // Equal start and end angles are a full circle, also when they are equal only on the file's nanodegree
      // grid. Altium (the Arc object): "A placed circle is an arc object that spans 360° (i.e. has the same
      // start and end angle)."
      const turn = delta && U.angle(delta, {signed: true}).value ? delta : 360;
      result.sweep = physical(direction * turn, "sweep", [...path, "sweep"], onResidual);
    }
    return reserved(value) ? {[LITERAL]: result} : result;
  }
  // Reading a physical vector needs no residual path. It can convert its leaves directly.
  function decodeVector(value, convert) {
    const n = value.length, out = new Array(n);
    for (let i = 0; i < n; i++) {
      const part = value[i];
      out[i] = Array.isArray(part) ? decodeVector(part, convert) : typeof part === "number" ? convert(part) : part;
    }
    return out;
  }
  function decode(value, key = "", literal = false, geometry = true, omit, stackup = false, isRoot = true) {
    if (key.length >= 2 && key.charCodeAt(0) === 120 && key.charCodeAt(1) === 45) return value;
    if (typeof value === "number") {
      if (geometry && lengths.has(key)) return U.mm(value);
      // Reverse the direction in exact nanodegrees and convert once, so 123.456 reads back as itself.
      if (geometry && clockwise.has(key)) return U.degrees((TURN - value) % TURN) || 0;
      if (geometry && (key === "sweep" || key === "bendAngle")) return U.degrees(value);
      return value;
    }
    if (value === null || typeof value !== "object") return geometry && (scalar.has(key) || (stackup && stackupScalar.has(key))) && U.isDecimal(value) ? Number(value) : value;
    if (Array.isArray(value)) {
      if (geometry && vectors.has(key)) return decodeVector(value, U.mm);
      if (geometry && key === "rotation") return decodeVector(value, U.degrees);
      const nextStackup = stackup || STACKUP_OWNERS.has(key);
      const folds = geometry && stackup && key === "bends";
      const n = value.length, out = new Array(n);
      for (let i = 0; i < n; i++) {
        const result = decode(value[i], "", false, geometry, undefined, nextStackup, false);
        out[i] = folds ? decodeFold(value[i], result) : result;
      }
      return out;
    }
    const keys = Object.keys(value);
    if (!literal && keys.length === 1) {
      if (Object.hasOwn(value, NUMBER) && U.isDecimal(value[NUMBER])) return Number(value[NUMBER]);
      if (Object.hasOwn(value, LITERAL)) return decode(value[LITERAL], key, true, geometry, omit, stackup, isRoot);
    }
    const nextStackup = stackup || STACKUP_OWNERS.has(key) || isLayerRecord(value, isRoot ? 0 : 1);
    const arc = geometry && arcShape(value) && typeof value.start === "number" && typeof value.sweep === "number";
    const result = {};
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i];
      if (omit?.has(name) || arc && (name === "start" || name === "sweep")) continue;
      const part = decode(value[name], name, false, geometry, undefined, nextStackup, false);
      // JSON properties are data even when the normal object prototype defines a setter.
      if (name === "__proto__") Object.defineProperty(result, name, {value: part, writable: true, enumerable: true, configurable: true});
      else result[name] = part;
    }
    if (arc) {
      result.start = U.degrees(value.start);
      result.end = U.degrees((value.start + value.sweep + TURN) % TURN);
      result.ccw = value.sweep > 0;
    }
    return result;
  }
  const AT = [["at", 0], ["at", 1]];
  function point(x, y, onResidual) {
    return [physical(x, "length", AT[0], onResidual), physical(y, "length", AT[1], onResidual)];
  }
  const FALLBACK = Symbol("quantize-fallback");
  const isPlainObj = v => { const p = Object.getPrototypeOf(v); return p === Object.prototype || p === null; };
  const SURROGATE_UNIT = /[\ud800-\udfff]/;
  const hasLoneSurrogate = s => SURROGATE_UNIT.test(s) && /[\ud800-\udfff]/u.test(s);
  function unwind(trail) {
    for (let i = trail.length - 3; i >= 0; i -= 3) trail[i][trail[i + 1]] = trail[i + 2];
    trail.length = 0;
  }
  function quantizeLength(value, path, onResidual) {
    if (!Number.isFinite(value)) return FALLBACK;
    const scaled = value * U.NM_PER_MM, exact = Math.round(scaled);
    if (Number.isSafeInteger(exact) && U.mm(exact) === value) return value || 0;
    if (onResidual?.bailOnResidual) return FALLBACK;
    return U.mm(physical(value, "length", path, onResidual));
  }
  function quantizeVector(value, kind, path, onResidual, depth, trail) {
    if (depth > 512) return FALLBACK;
    for (let i = 0, n = value.length; i < n; i++) {
      const part = value[i];
      if (typeof part === "number") {
        if (!Number.isFinite(part)) return FALLBACK;
        let next;
        if (kind === "length") {
          const scaled = part * U.NM_PER_MM, exact = Math.round(scaled);
          if (Number.isSafeInteger(exact) && U.mm(exact) === part) next = part || 0;
          else {
            if (onResidual?.bailOnResidual) return FALLBACK;
            path.push(i); next = U.mm(physical(part, "length", path, onResidual)); path.pop();
          }
        } else {
          if (onResidual?.bailOnResidual) {
            const r = U.quantity(part, "angle");
            if (r.residual) return FALLBACK;
            next = U.degrees(r.value);
          } else {
            path.push(i); next = U.degrees(physical(part, "angle", path, onResidual)); path.pop();
          }
        }
        if (!Object.is(next, part)) { trail.push(value, i, part); value[i] = next; }
      } else if (Array.isArray(part)) {
        path.push(i);
        const r = quantizeVector(part, kind, path, onResidual, depth + 1, trail);
        path.pop();
        if (r === FALLBACK) return FALLBACK;
      } else if (typeof part === "string") {
        if (hasLoneSurrogate(part)) return FALLBACK;
      } else if (part !== null && typeof part !== "boolean") {
        return FALLBACK;
      }
    }
    return value;
  }
  // Single-pass in-place equivalent of asRead(live, decode(F.written(encode(live)))).
  // Returns FALLBACK for exotic inputs (x- keys, $number/$literal, __proto__, stackup bends,
  // non-plain objects, non-finite numbers, lone surrogates, or depth > 512) so callers fall back to the full codec.
  function quantize(value, key = "", path = [], onResidual, geometry = true, stackup = false, depth = 0, omit = null, trail = null) {
    const ownTrail = !trail;
    if (ownTrail) trail = [];
    try {
      const res = quantizeInner(value, key, path, onResidual, geometry, stackup, depth, omit, trail);
      if (res === FALLBACK && ownTrail && trail.length) unwind(trail);
      return res;
    } catch (e) {
      if (ownTrail && trail.length) unwind(trail);
      throw e;
    }
  }
  function quantizeInner(value, key, path, onResidual, geometry, stackup, depth, omit, trail) {
    if (depth > 512) return FALLBACK;
    if (key.length >= 2 && key.charCodeAt(0) === 120 && key.charCodeAt(1) === 45) return FALLBACK;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return FALLBACK;
      if (geometry) {
        if (lengths.has(key)) return quantizeLength(value, path, onResidual);
        if (clockwise.has(key)) {
          if (onResidual?.bailOnResidual) {
            const r = U.quantity(value, "clockwise");
            if (r.residual) return FALLBACK;
            return U.degrees((TURN - r.value) % TURN) || 0;
          }
          return U.degrees((TURN - physical(value, "clockwise", path, onResidual)) % TURN) || 0;
        }
        if (key === "sweep" || key === "bendAngle") {
          if (onResidual?.bailOnResidual) {
            const r = U.quantity(value, "sweep");
            if (r.residual) return FALLBACK;
            return U.degrees(r.value);
          }
          return U.degrees(physical(value, "sweep", path, onResidual));
        }
        if (scalar.has(key) || (stackup && stackupScalar.has(key))) return Number(U.decimal(value));
      }
      return Number.isSafeInteger(value) ? value || 0 : Number(U.decimal(value));
    }
    if (typeof value === "string") return hasLoneSurrogate(value) ? FALLBACK : value;
    if (value === null || typeof value === "boolean") return value;
    if (typeof value !== "object") return FALLBACK;
    if (Array.isArray(value)) {
      if (geometry && vectors.has(key)) return quantizeVector(value, "length", path, onResidual, depth, trail);
      if (geometry && key === "rotation") return quantizeVector(value, "angle", path, onResidual, depth, trail);
      if (geometry && stackup && key === "bends") return FALLBACK;
      const nextStackup = stackup || STACKUP_OWNERS.has(key);
      for (let i = 0, n = value.length; i < n; i++) {
        const part = value[i];
        path.push(i);
        const next = quantizeInner(part, "", path, onResidual, geometry, nextStackup, depth + 1, null, trail);
        path.pop();
        if (next === FALLBACK) return FALLBACK;
        if (!Object.is(next, part)) { trail.push(value, i, part); value[i] = next; }
      }
      return value;
    }
    if (!isPlainObj(value) || reserved(value) || Object.hasOwn(value, "__proto__")) return FALLBACK;
    const nextStackup = stackup || STACKUP_OWNERS.has(key) || isLayerRecord(value, path.length);
    const arc = geometry && arcShape(value) && typeof value.start === "number" && typeof value.end === "number" && typeof value.ccw === "boolean";
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i];
      if (omit?.has(name)) continue;
      if (hasLoneSurrogate(name)) return FALLBACK;
      const part = value[name];
      if (part === undefined || arc && (name === "start" || name === "end" || name === "ccw")) continue;
      path.push(name);
      const next = quantizeInner(part, name, path, onResidual, geometry, nextStackup, depth + 1, null, trail);
      path.pop();
      if (next === FALLBACK) return FALLBACK;
      if (!Object.is(next, part)) { trail.push(value, name, part); value[name] = next; }
    }
    if (arc) {
      if (!Number.isFinite(value.start) || !Number.isFinite(value.end)) return FALLBACK;
      const direction = value.ccw ? 1 : -1;
      const delta = (direction * (value.end - value.start) % 360 + 360) % 360;
      const turn = delta && U.angle(delta, {signed: true}).value ? delta : 360;
      const oldStart = value.start, oldEnd = value.end, oldCcw = value.ccw;
      let nextStart, nextEnd, nextCcw;
      if (onResidual?.bailOnResidual) {
        const rs = U.quantity(oldStart, "angle"), rw = U.quantity(direction * turn, "sweep");
        if (rs.residual || rw.residual) return FALLBACK;
        nextStart = U.degrees(rs.value);
        nextEnd = U.degrees((rs.value + rw.value + TURN) % TURN);
        nextCcw = rw.value > 0;
      } else {
        path.push("start"); const qStart = physical(oldStart, "angle", path, onResidual); path.pop();
        path.push("sweep"); const qSweep = physical(direction * turn, "sweep", path, onResidual); path.pop();
        nextStart = U.degrees(qStart);
        nextEnd = U.degrees((qStart + qSweep + TURN) % TURN);
        nextCcw = qSweep > 0;
      }
      if (!Object.is(nextStart, oldStart)) { trail.push(value, "start", oldStart); value.start = nextStart; }
      if (!Object.is(nextEnd, oldEnd)) { trail.push(value, "end", oldEnd); value.end = nextEnd; }
      if (!Object.is(nextCcw, oldCcw)) { trail.push(value, "ccw", oldCcw); value.ccw = nextCcw; }
    }
    return value;
  }
  function quantizePoint(item, onResidual, trail) {
    const oldX = item.x, oldY = item.y;
    const qx = quantizeLength(oldX, AT[0], onResidual), qy = quantizeLength(oldY, AT[1], onResidual);
    if (qx === FALLBACK || qy === FALLBACK) return FALLBACK;
    if (!Object.is(qx, oldX)) { if (trail) trail.push(item, "x", oldX); item.x = qx; }
    if (!Object.is(qy, oldY)) { if (trail) trail.push(item, "y", oldY); item.y = qy; }
    return true;
  }
  const decodeFields = (value, omit) => decode(value, "", false, true, omit);
  const encodeOpaque = value => encode(value, "", [], undefined, false);
  const decodeOpaque = value => decode(value, "", false, false);
  return Object.freeze({encode, decode, decodeFields, encodeOpaque, decodeOpaque, point, nativeField, quantize, quantizePoint, unwind, hasLoneSurrogate, FALLBACK});
})();
